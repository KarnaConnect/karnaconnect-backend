const express = require('express');
const { createClient } = require('@supabase/supabase-js');
const { Resend } = require('resend');
const resend = new Resend(process.env.RESEND_API_KEY);
const admin = require('firebase-admin');
const cron = require('node-cron');
const { Readable } = require('stream');

const app = express();

// CORS — allow dashboard and local dev
app.use((req, res, next) => {
  const allowed = ['https://dashboard.mashai.com.au', 'https://mashboard.karnaconnect.com.au', 'http://localhost:3000', 'http://localhost:3001'];
  const origin = req.headers.origin;
  if (allowed.includes(origin)) res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});

app.use(express.json());

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_SERVICE_KEY || process.env.SUPABASE_ANON_KEY
);

// Initialize Firebase Admin
try {
  if (!admin.apps.length) {
    admin.initializeApp({
      credential: admin.credential.cert({
        projectId: process.env.FIREBASE_PROJECT_ID,
        clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
        privateKey: process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n')
      })
    });
    console.log('Firebase Admin initialized successfully');
  }
} catch (err) {
  console.log('Firebase Admin initialization error:', err.message);
}

// Mash sales outreach (cold-call agent, compliant pacing, call tools)
const outreach = require('./outreach')(app, { supabase, resend });

async function getClientIdFromPhoneNumberId(phoneNumberId) {
  if (!phoneNumberId) return null

  const { data, error } = await supabase
    .from('clients')
    .select('id')
    .eq('vapi_phone_number_id', phoneNumberId)
    .single()

  if (error || !data) {
    console.log('No client found for phone number ID:', phoneNumberId)
    return null
  }

  return data.id
}

async function getClientDetails(clientId) {
  if (!clientId) return { email: 'info@karnaconnect.com.au', name: 'KarnaConnect' }

  const { data, error } = await supabase
    .from('clients')
    .select('business_name, contact_email')
    .eq('id', clientId)
    .single()

  if (error || !data) return { email: 'info@karnaconnect.com.au', name: 'KarnaConnect' }

  return { email: data.contact_email, name: data.business_name }
}

async function sendPushNotification(clientId, title, body, url) {
  try {
    const { data: tokens, error } = await supabase
      .from('device_tokens')
      .select('token')
      .eq('client_id', clientId)

    if (error || !tokens || tokens.length === 0) {
      console.log('No device tokens found for client:', clientId)
      return
    }

    for (const { token } of tokens) {
      try {
        await admin.messaging().send({
          notification: { title, body },
          data: { url: url || 'https://dashboard.mashai.com.au' },
          token
        })
        console.log('Push notification sent successfully')
      } catch (err) {
        console.log('Error sending push notification:', err.message)
        if (err.code === 'messaging/registration-token-not-registered') {
          await supabase.from('device_tokens').delete().eq('token', token)
          console.log('Removed invalid token')
        }
      }
    }
  } catch (err) {
    console.log('Push notification error:', err.message)
  }
}

app.get('/', (req, res) => {
  res.send('KarnaConnect API is running');
});

// ── VAPI Tools ────────────────────────────────────────────────────────────────

// Called by VAPI agents that need to know the current Perth time
// to determine whether a call is during business hours or after hours.
// Perth is always UTC+8, no daylight saving — calculated directly from UTC
// to avoid relying on server timezone or Intl ICU support.
app.post('/tools/current-time', (req, res) => {
  // Shift UTC timestamp by +8 hours to get Perth local time
  const perthMs = Date.now() + 8 * 3600 * 1000;
  const p = new Date(perthMs);

  // Use UTC getters — they now reflect Perth local time
  const day  = p.getUTCDay();    // 0=Sun, 6=Sat
  const hour = p.getUTCHours();
  const min  = p.getUTCMinutes();

  // Format readable time string
  const DAYS   = ['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  const MONTHS = ['January','February','March','April','May','June','July','August','September','October','November','December'];
  const ampm   = hour >= 12 ? 'PM' : 'AM';
  const h12    = hour % 12 || 12;
  const minStr = min.toString().padStart(2, '0');
  const perth  = `${DAYS[day]} ${p.getUTCDate()} ${MONTHS[p.getUTCMonth()]} ${p.getUTCFullYear()}, ${h12}:${minStr} ${ampm} Perth time`;

  // Business hours: Mon–Fri 8:00am–5:30pm
  const totalMinutes  = hour * 60 + min;
  const isWeekday     = day >= 1 && day <= 5;
  const isBusinessHours = isWeekday && totalMinutes >= 480 && totalMinutes < 1050;

  const status = isBusinessHours
    ? 'Within business hours (Monday–Friday 8:00am–5:30pm Perth time). The team is available but may be busy on other calls.'
    : 'Outside business hours. The business is currently closed.';

  res.json({ result: `Current Perth time: ${perth}. ${status}` });
});

// ── Mash Sales Agent Tools ───────────────────────────────────────────────────

app.post('/tools/capture-lead', async (req, res) => {
  const { name, business_name, industry, phone, email, notes } = req.body;
  try {
    const emailHtml = `
      <div style="font-family:Segoe UI,sans-serif;max-width:600px;margin:0 auto;background:#f8fafc;padding:20px;">
        <div style="background:linear-gradient(135deg,#534AB7,#7F77DD);border-radius:12px 12px 0 0;padding:24px;text-align:center;">
          <h1 style="color:white;margin:0;font-size:1.3rem;">New Lead — Mash AI</h1>
        </div>
        <div style="background:white;border-radius:0 0 12px 12px;padding:28px;border:1px solid #e2e8f0;border-top:none;">
          <p><strong>Name:</strong> ${name || 'Not captured'}</p>
          <p><strong>Business:</strong> ${business_name || 'Not captured'}</p>
          <p><strong>Industry:</strong> ${industry || 'Not captured'}</p>
          <p><strong>Phone:</strong> ${phone || 'Not captured'}</p>
          <p><strong>Email:</strong> ${email || 'Not captured'}</p>
          <p><strong>Notes:</strong> ${notes || 'None'}</p>
          <a href="https://dashboard.mashai.com.au" style="display:block;text-align:center;background:linear-gradient(135deg,#534AB7,#7F77DD);color:white;padding:13px 20px;border-radius:8px;text-decoration:none;font-weight:700;margin-top:20px;">View Dashboard</a>
        </div>
      </div>`;
    await resend.emails.send({
      from: 'Mash <noreply@mashai.com.au>',
      to: 'syedadilshah@live.com',
      subject: `New Lead: ${name || 'Unknown'} — ${business_name || 'Unknown Business'}`,
      html: emailHtml
    });
    console.log('Lead captured and emailed:', name, business_name);
    res.json({ result: 'Lead captured successfully. Adil has been notified.' });
  } catch (err) {
    console.error('Lead capture error:', err.message);
    res.json({ result: 'Lead details noted. Our team will follow up shortly.' });
  }
});

app.post('/tools/book-meeting', async (req, res) => {
  const { name, business_name, phone, email, preferred_date, preferred_time, notes } = req.body;
  try {
    const emailHtml = `
      <div style="font-family:Segoe UI,sans-serif;max-width:600px;margin:0 auto;background:#f8fafc;padding:20px;">
        <div style="background:linear-gradient(135deg,#534AB7,#7F77DD);border-radius:12px 12px 0 0;padding:24px;text-align:center;">
          <h1 style="color:white;margin:0;font-size:1.3rem;">Meeting Request — Mash AI</h1>
        </div>
        <div style="background:white;border-radius:0 0 12px 12px;padding:28px;border:1px solid #e2e8f0;border-top:none;">
          <p><strong>Name:</strong> ${name || 'Not captured'}</p>
          <p><strong>Business:</strong> ${business_name || 'Not captured'}</p>
          <p><strong>Phone:</strong> ${phone || 'Not captured'}</p>
          <p><strong>Email:</strong> ${email || 'Not captured'}</p>
          <p><strong>Preferred Date:</strong> ${preferred_date || 'Flexible'}</p>
          <p><strong>Preferred Time:</strong> ${preferred_time || 'Flexible'}</p>
          <p><strong>Notes:</strong> ${notes || 'None'}</p>
          <p style="margin-top:20px;padding:14px;background:#EEEDFE;border-radius:8px;color:#534AB7;font-weight:600;">ACTION REQUIRED: Please confirm and add to your calendar.</p>
        </div>
      </div>`;
    await resend.emails.send({
      from: 'Mash <noreply@mashai.com.au>',
      to: 'syedadilshah@live.com',
      subject: `Meeting Request: ${name || 'Unknown'} — ${preferred_date || 'Date TBC'} ${preferred_time || ''}`,
      html: emailHtml
    });
    console.log('Meeting booked and emailed:', name, preferred_date, preferred_time);
    res.json({ result: `Perfect. Your meeting request has been sent to our team. Adil will confirm the time with you shortly at ${email || 'your email'} or ${phone || 'your number'}.` });
  } catch (err) {
    console.error('Meeting booking error:', err.message);
    res.json({ result: 'Meeting request noted. Our team will be in touch to confirm a time.' });
  }
});

// ── WhatsApp webhook ─────────────────────────────────────────────────────────

// Verification handshake (Meta sends GET to verify the webhook URL)
app.get('/webhook/whatsapp', (req, res) => {
  const mode = req.query['hub.mode'];
  const token = req.query['hub.verify_token'];
  const challenge = req.query['hub.challenge'];
  if (mode === 'subscribe' && token === process.env.WHATSAPP_VERIFY_TOKEN) {
    console.log('WhatsApp webhook verified');
    return res.status(200).send(challenge);
  }
  res.sendStatus(403);
});

// Incoming WhatsApp messages
app.post('/webhook/whatsapp', async (req, res) => {
  try {
    res.sendStatus(200); // Ack immediately

    const entry = req.body?.entry?.[0];
    const change = entry?.changes?.[0];
    const value = change?.value;
    if (!value?.messages?.length) return;

    const message = value.messages[0];
    const phoneNumberId = value.metadata?.phone_number_id;
    const from = message.from; // customer's WhatsApp number
    const text = message.type === 'text' ? message.text?.body : null;
    if (!text) return;

    console.log(`WhatsApp message from ${from}: ${text}`);

    // Find client + agent config
    const { data: agent } = await supabase
      .from('whatsapp_agents')
      .select('*, clients(business_name)')
      .eq('phone_number_id', phoneNumberId)
      .single();

    if (!agent) {
      console.log('No WhatsApp agent configured for phone_number_id:', phoneNumberId);
      return;
    }

    // Fetch recent conversation history for context (last 10 messages)
    const { data: history } = await supabase
      .from('whatsapp_messages')
      .select('role, content')
      .eq('whatsapp_phone_number_id', phoneNumberId)
      .eq('whatsapp_from', from)
      .order('created_at', { ascending: false })
      .limit(10);

    const messages = [
      { role: 'system', content: agent.system_prompt || `You are a helpful assistant for ${agent.clients?.business_name}. Be concise and friendly.` },
      ...(history || []).reverse().map(h => ({ role: h.role, content: h.content })),
      { role: 'user', content: text }
    ];

    // Get AI response
    const aiRes = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${process.env.OPENAI_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ model: 'gpt-4o-mini', messages, max_tokens: 300 })
    });
    const aiData = await aiRes.json();
    const reply = aiData.choices?.[0]?.message?.content;
    if (!reply) return;

    // Send reply via WhatsApp
    const token = agent.meta_access_token || process.env.META_ACCESS_TOKEN;
    await fetch(`https://graph.facebook.com/v19.0/${phoneNumberId}/messages`, {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        messaging_product: 'whatsapp',
        to: from,
        type: 'text',
        text: { body: reply }
      })
    });

    // Save both messages to DB
    await supabase.from('whatsapp_messages').insert([
      { whatsapp_phone_number_id: phoneNumberId, whatsapp_from: from, role: 'user', content: text, client_id: agent.client_id },
      { whatsapp_phone_number_id: phoneNumberId, whatsapp_from: from, role: 'assistant', content: reply, client_id: agent.client_id }
    ]);

    // Log as a call record so it shows in the dashboard
    // We upsert by conversation key — update existing open conversation or create new one
    const { data: existing } = await supabase
      .from('calls')
      .select('id, full_transcript, call_summary')
      .eq('channel', 'whatsapp')
      .eq('whatsapp_phone_number_id', phoneNumberId)
      .eq('whatsapp_from', from)
      .eq('client_id', agent.client_id)
      .gte('created_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString()) // within last 24h
      .order('created_at', { ascending: false })
      .limit(1)
      .single();

    const transcript = existing
      ? existing.full_transcript + `\nCustomer: ${text}\nAgent: ${reply}`
      : `Customer: ${text}\nAgent: ${reply}`;

    if (existing) {
      await supabase.from('calls').update({ full_transcript: transcript, ended_at: new Date().toISOString() }).eq('id', existing.id);
    } else {
      await supabase.from('calls').insert([{
        channel: 'whatsapp',
        whatsapp_phone_number_id: phoneNumberId,
        whatsapp_from: from,
        caller_number: from,
        client_id: agent.client_id,
        full_transcript: transcript,
        call_outcome: 'active',
        started_at: new Date().toISOString(),
        ended_at: new Date().toISOString(),
        direction: 'inbound'
      }]);
    }

  } catch (err) {
    console.error('WhatsApp webhook error:', err.message);
  }
});

// ── VAPI webhook ──────────────────────────────────────────────────────────────
function fallbackSummary(message, direction, outcome) {
  const sd = message.analysis?.structuredData || {};
  const secs = Math.round(message.durationSeconds || 0);
  const turns = (message.artifact?.messages || []).filter(m => m.role === 'user' || m.role === 'bot' || m.role === 'assistant').length;
  const parts = [`Short ${direction} call (${secs}s${turns ? `, ${turns} turns` : ''}).`];
  if (sd.contact_name || sd.caller_name) parts.push(`Spoke with ${sd.contact_name || sd.caller_name}.`);
  if (outcome) parts.push(`Outcome: ${outcome}.`);
  if (sd.current_call_handling) parts.push(`Handles calls today: ${sd.current_call_handling}.`);
  if (sd.main_objection) parts.push(`Objection: ${sd.main_objection}.`);
  if (sd.intent) parts.push(`Reason: ${sd.intent}.`);
  if (message.endedReason) parts.push(`Ended: ${message.endedReason.replace(/-/g, ' ')}.`);
  parts.push('No AI summary was generated for this call; see the transcript.');
  return parts.join(' ');
}

app.post('/webhook/vapi', async (req, res) => {
  console.log('Webhook received');

  const body = req.body;
  const message = body.message || body;

  // Only process the final end-of-call report; ignore all intermediate events
  if (message.type !== 'end-of-call-report') {
    console.log('Ignoring event type:', message.type);
    return res.sendStatus(200);
  }

  const result = await handleEndOfCallReport(message);
  if (result.error) return res.status(500).json({ error: result.error });
  res.json({ success: true, data: result.data });
});

// Saves an end-of-call report (from the VAPI webhook, or rebuilt from VAPI's API by the missed-call check)
async function handleEndOfCallReport(message) {
  const call = message.call || {};
  const analysis = message.analysis || {};
  const customer = message.customer || call.customer || {};
  const phoneNumberId = call.phoneNumberId;

  console.log('Phone Number ID received:', phoneNumberId);
  console.log('Full call object:', JSON.stringify(call));
  const clientId = await getClientIdFromPhoneNumberId(phoneNumberId)
  console.log('Client ID:', clientId);
  console.log('Caller:', customer.number);

  const fullTranscript = message.artifact?.transcript || null;
  const recordingUrl = message.artifact?.recordingUrl || null;

  const direction = call.type === 'outboundPhoneCall' ? 'outbound' : 'inbound';

  const outcomeMap = {
    'customer-ended-call': 'Completed',
    'assistant-ended-call': 'Completed',
    'silence-timed-out': 'Silence Timeout',
    'max-duration-exceeded': 'Max Duration',
    'voicemail': 'Voicemail',
    'no-answer': 'No Answer',
    'busy': 'Busy',
    'failed': 'Failed',
    'error': 'Error',
  };
  const rawOutcome = message.endedReason || '';
  const callOutcome = outcomeMap[rawOutcome] || rawOutcome;

  // Prefer structured outcome from VAPI analysis if available
  const structuredData = analysis.structuredData || {};
  const finalOutcome = structuredData.outcome || callOutcome;
  // VAPI skips the AI summary on very short calls, so fall back to what we know
  const callSummary = analysis.summary || fallbackSummary(message, direction, finalOutcome);
  message.summaryText = callSummary;

  const callRecord = {
    vapi_call_id: call.id,
    caller_number: customer.number,
    call_duration: message.durationSeconds,
    call_outcome: finalOutcome,
    call_summary: callSummary,
    started_at: call.createdAt,
    ended_at: message.endedAt,
    client_id: clientId,
    full_transcript: fullTranscript,
    recording_url: recordingUrl,
    direction
  };

  // Upsert on vapi_call_id — prevents duplicates when VAPI sends multiple end-of-call-report events
  const { data, error } = await supabase.from('calls')
    .upsert(callRecord, { onConflict: 'vapi_call_id', ignoreDuplicates: false });

  if (error) {
    console.log('Supabase error:', error);
    return { error };
  }

  console.log('Call saved successfully');

  // Update the campaign contact if this was a sales outreach call
  await outreach.onCallEnded(message).catch(err => console.error('Outreach call update failed:', err.message));

  // Copy the recording into our own storage now — VAPI only serves recordings for 14 days
  if (recordingUrl && call.id) {
    archiveRecording(call.id).catch(err => console.error('Recording archive failed:', call.id, err.message));
  }

  if (clientId && message.durationSeconds) {
    const minutes = message.durationSeconds / 60;
    await supabase.rpc('increment_minutes', {
      client_id_input: clientId,
      minutes_to_add: minutes
    });
    console.log('Minutes updated for client:', clientId, '+', minutes.toFixed(2), 'min');
  }

  // Send push notification
  if (clientId) {
    const caller = customer.number || 'Unknown'
    const summary = analysis.summary
      ? analysis.summary.substring(0, 100) + '...'
      : 'New call handled by Mash'
    await sendPushNotification(
      clientId,
      '📞 New call from ' + caller,
      summary,
      'https://dashboard.mashai.com.au'
    )
  }

  const clientDetails = await getClientDetails(clientId)
  const notifyEmail = clientDetails.email
  const businessName = clientDetails.name

  if (notifyEmail) {
    const duration = message.durationSeconds ? `${Math.round(message.durationSeconds)}s` : 'Unknown';
    const outcome = message.endedReason || 'Unknown';
    const caller = customer.number || 'Unknown';
    const summary = analysis.summary || 'No summary available';

    const emailHtml = '<div style="font-family:Segoe UI,sans-serif;max-width:600px;margin:0 auto;background:#f8fafc;padding:20px;"><div style="background:linear-gradient(135deg,#534AB7,#7F77DD);border-radius:12px 12px 0 0;padding:24px;text-align:center;"><h1 style="color:white;margin:0;font-size:1.3rem;">New Call — Mash</h1><p style="color:rgba(255,255,255,0.8);margin:6px 0 0;font-size:0.85rem;">' + businessName + '</p></div><div style="background:white;border-radius:0 0 12px 12px;padding:28px;border:1px solid #e2e8f0;border-top:none;"><p><strong>Caller:</strong> ' + caller + '</p><p><strong>Duration:</strong> ' + duration + '</p><p><strong>Outcome:</strong> ' + outcome + '</p><p><strong>Summary:</strong> ' + summary + '</p><a href="https://dashboard.mashai.com.au" style="display:block;text-align:center;background:linear-gradient(135deg,#534AB7,#7F77DD);color:white;padding:13px 20px;border-radius:8px;text-decoration:none;font-weight:700;margin-top:20px;">View Dashboard</a></div></div>';

    try {
      await resend.emails.send({
        from: 'Mash <noreply@mashai.com.au>',
        to: notifyEmail,
        subject: 'New Call - ' + caller + ' (' + duration + ') - ' + businessName,
        html: emailHtml
      });
      console.log('Email sent successfully');
    } catch (emailError) {
      console.log('Email error:', emailError.message);
    }
  }

  return { data };
}

app.get('/backfill', async (req, res) => {
  console.log('Starting backfill...');
  try {
    const response = await fetch('https://api.vapi.ai/call?limit=100', {
      headers: { 'Authorization': 'Bearer ' + process.env.VAPI_API_KEY }
    });
    const vapiCalls = await response.json();
    console.log('Found ' + vapiCalls.length + ' calls in VAPI');
    let updated = 0;
    let skipped = 0;
    for (const call of vapiCalls) {
      const recordingUrl = call.recordingUrl || call.artifact?.recordingUrl || null;
      const transcript = call.transcript || call.artifact?.transcript || null;
      const summary = call.analysis?.summary || null;
      if (!recordingUrl && !transcript && !summary) { skipped++; continue; }
      const { error } = await supabase.from('calls').update({
        recording_url: recordingUrl,
        full_transcript: transcript,
        call_summary: summary
      }).eq('vapi_call_id', call.id);
      if (error) { console.log('Error updating call:', call.id, error.message); }
      else { updated++; }
    }
    res.json({ success: true, updated, skipped });
  } catch (err) {
    console.log('Backfill error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/notify-onboard', async (req, res) => {
  const { business_name, contact_name, contact_email, contact_phone, plan_name, agent_name, vapi_agent_id } = req.body;
  const emailHtml = '<div style="font-family:Segoe UI,sans-serif;max-width:600px;margin:0 auto;padding:20px;"><h2>New Client Onboarded</h2><p><strong>Business:</strong> ' + business_name + '</p><p><strong>Contact:</strong> ' + contact_name + '</p><p><strong>Email:</strong> ' + contact_email + '</p><p><strong>Phone:</strong> ' + contact_phone + '</p><p><strong>Plan:</strong> ' + plan_name + '</p><p><strong>Agent:</strong> ' + agent_name + '</p><p><strong>VAPI ID:</strong> ' + vapi_agent_id + '</p><a href="https://dashboard.vapi.ai">Review Agent in VAPI</a></div>';
  try {
    await resend.emails.send({
      from: 'Mash <noreply@mashai.com.au>',
      to: 'info@karnaconnect.com.au',
      subject: 'New Client - ' + business_name + ' (' + plan_name + ' Plan)',
      html: emailHtml
    });
    res.json({ success: true });
  } catch (err) {
    console.log('Email error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/create-agent', async (req, res) => {
  const {
    client_id, business_name, industry, contact_name, contact_email,
    contact_phone, agent_name, business_description, services,
    service_area, business_hours, after_hours, agent_goal,
    tone, always_say, never_say, faqs, plan_name, vapi_phone_number_id
  } = req.body;

  console.log('Creating VAPI agent for:', business_name);

  const systemPrompt = 'CRITICAL RULE: You must ask only ONE question at a time. Never combine multiple questions in a single response.\n\n'
    + 'You are ' + agent_name + ', a friendly and professional AI assistant for ' + business_name
    + (industry ? ' — a ' + industry + ' business' : '') + '.'
    + (business_description ? ' ' + business_description : '') + '\n\n'
    + (services ? 'Services offered:\n' + services + '\n\n' : '')
    + (service_area ? 'Service area: ' + service_area + '\n\n' : '')
    + (business_hours ? 'Business hours: ' + business_hours + '\n\n' : '')
    + 'Your main goal is to: ' + (agent_goal || 'answer enquiries and capture caller details for the team to follow up') + '\n\n'
    + 'When someone calls:\n'
    + '- Warmly greet the caller and introduce yourself as ' + agent_name + ' from ' + business_name + '\n'
    + '- Understand what they need and help them accordingly\n'
    + '- Collect their details one at a time: full name, best contact number, email, and the nature of their enquiry\n'
    + '- Let them know the team will be in touch as soon as possible\n\n'
    + (after_hours ? 'After hours: ' + after_hours : 'If after hours, let callers know the team will contact them next business day.') + '\n'
    + (tone ? 'Tone: ' + tone : 'Be warm, professional and conversational.') + '\n'
    + (always_say ? 'Always mention: ' + always_say + '\n' : '')
    + (never_say ? 'Never say: ' + never_say + '\n' : '')
    + (faqs ? 'FAQs:\n' + faqs + '\n' : '')
    + '\nAlways use Australian English.';

  const agentName = (business_name + ' ' + agent_name).substring(0, 38);

  try {
    const vapiResponse = await fetch('https://api.vapi.ai/assistant', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + process.env.VAPI_API_KEY,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        name: agentName,
        model: {
          provider: 'openai',
          model: 'gpt-4.1',
          messages: [{ role: 'system', content: systemPrompt }]
        },
        voice: {
          provider: '11labs',
          voiceId: 'ZkDZ5VCyH0GGbxO7o4aO',
          model: 'eleven_turbo_v2_5',
          stability: 0.5,
          similarityBoost: 0.75,
          speed: 1.1
        },
        firstMessage: 'Thanks for calling ' + business_name + '. I am ' + agent_name + ', your AI assistant. How can I help you today?',
        transcriber: {
          provider: 'deepgram',
          model: 'flux-general-en',
          language: 'en'
        },
        serverMessages: ['end-of-call-report'],
        clientMessages: ['transcript'],
        server: {
          url: 'https://expressjs-production-48b3.up.railway.app/webhook/vapi'
        },
        analysisPlan: {
          summaryPrompt: 'Summarise this call in 2-3 sentences. Include: who called, what they needed, and what was resolved or left for follow-up. Write in third person, past tense.',
          structuredDataPlan: {
            schema: {
              type: 'object',
              properties: {
                caller_name: { type: 'string', description: 'Full name of the caller if provided' },
                intent: { type: 'string', description: 'Primary reason for the call, e.g. price enquiry, book appointment, complaint, general enquiry' },
                outcome: { type: 'string', enum: ['Lead Captured', 'Appointment Booked', 'Enquiry Handled', 'Callback Requested', 'Not Interested', 'Wrong Number', 'Other'] },
                follow_up_required: { type: 'boolean', description: 'Whether the business needs to follow up with this caller' }
              }
            }
          },
          successEvaluationPlan: {
            rubric: 'DescriptiveScale'
          }
        }
      })
    });

    const vapiAgent = await vapiResponse.json();
    console.log('VAPI full response:', JSON.stringify(vapiAgent));
    console.log('VAPI agent ID:', vapiAgent.id);

    if (vapiAgent.id) {
      const updateData = { vapi_agent_id: vapiAgent.id }
      if (vapi_phone_number_id) updateData.vapi_phone_number_id = vapi_phone_number_id
      await supabase.from('clients').update(updateData).eq('id', client_id);
      console.log('Client updated with VAPI agent ID');
    }

    const emailHtml = '<div style="font-family:Segoe UI,sans-serif;max-width:600px;margin:0 auto;padding:20px;"><h2>New Client Onboarded</h2><p><strong>Business:</strong> ' + business_name + '</p><p><strong>Contact:</strong> ' + contact_name + '</p><p><strong>Email:</strong> ' + contact_email + '</p><p><strong>Phone:</strong> ' + contact_phone + '</p><p><strong>Plan:</strong> ' + plan_name + '</p><p><strong>Agent:</strong> ' + agent_name + '</p><p><strong>VAPI ID:</strong> ' + (vapiAgent.id || 'Failed') + '</p><br><p>Next steps: Review agent in VAPI, assign Twilio number, update vapi_phone_number_id in Supabase, test call, create client login.</p><a href="https://dashboard.vapi.ai">Review Agent in VAPI</a></div>';

    try {
      await resend.emails.send({
        from: 'Mash <noreply@mashai.com.au>',
        to: 'info@karnaconnect.com.au',
        subject: 'New Client - ' + business_name + ' (' + plan_name + ' Plan)',
        html: emailHtml
      });
      console.log('Notification email sent');
    } catch (emailErr) {
      console.log('Email error (non-fatal):', emailErr.message);
    }

    res.json({ success: true, vapi_agent_id: vapiAgent.id });

  } catch (err) {
    console.error('Create agent error:', err.message);
    res.status(500).json({ error: err.message });
  }
});

app.post('/webhook/stripe', express.raw({type: 'application/json'}), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    const stripe = require('stripe')(process.env.STRIPE_SECRET_KEY);
    event = stripe.webhooks.constructEvent(req.body, sig, process.env.STRIPE_WEBHOOK_SECRET);
  } catch (err) {
    console.log('Stripe webhook error:', err.message);
    return res.status(400).json({ error: err.message });
  }

  console.log('Stripe event:', event.type);

  if (event.type === 'checkout.session.completed') {
    const session = event.data.object;
    const clientId = session.metadata?.client_id;
    const businessName = session.metadata?.business_name;
    console.log('Payment completed for:', businessName, clientId);

    if (clientId) {
      // Activate client
      await supabase.from('clients').update({
        active: true,
        stripe_customer_id: session.customer,
        stripe_subscription_id: session.subscription
      }).eq('id', clientId);
      console.log('Client activated:', clientId);

      // Get client details
      const { data: clientData } = await supabase
        .from('clients')
        .select('contact_email, contact_name, business_name')
        .eq('id', clientId)
        .single();

      if (clientData?.contact_email) {
        // Generate temporary password
        const tempPassword = 'Mash' + Math.random().toString(36).slice(-6).toUpperCase() + '!';

        // Create Supabase auth user
        const { data: authUser, error: authError } = await supabase.auth.admin.createUser({
          email: clientData.contact_email,
          password: tempPassword,
          email_confirm: true
        });

        if (authError) {
          console.log('Auth user creation error:', authError.message);
        } else if (authUser?.user) {
          // Link user to client
          const { error: linkError } = await supabase.from('user_clients').insert({
            user_id: authUser.user.id,
            client_id: clientId,
            role: 'client'
          });

          if (linkError) {
            console.log('User client link error:', linkError.message);
          } else {
            console.log('User created and linked to client:', clientId);
          }

          // Send welcome email
          const welcomeHtml = `
            <div style="font-family:Segoe UI,sans-serif;max-width:600px;margin:0 auto;background:#f8fafc;padding:20px;">
              <div style="background:linear-gradient(135deg,#1a1535,#211a42);border-radius:12px 12px 0 0;padding:32px;text-align:center;">
                <svg width="48" height="48" viewBox="0 0 48 48" style="margin-bottom:16px;">
                  <circle cx="24" cy="24" r="24" fill="#EEEDFE"/>
                  <rect x="10" y="18" width="4" height="12" rx="2" fill="#534AB7"/>
                  <rect x="16" y="13" width="4" height="22" rx="2" fill="#534AB7"/>
                  <rect x="22" y="8" width="4" height="32" rx="2" fill="#7F77DD"/>
                  <rect x="28" y="13" width="4" height="22" rx="2" fill="#534AB7"/>
                  <rect x="34" y="18" width="4" height="12" rx="2" fill="#534AB7"/>
                </svg>
                <h1 style="color:#fff;margin:0;font-size:1.4rem;font-weight:800;">Welcome to Mash!</h1>
                <p style="color:#AFA9EC;margin:8px 0 0;font-size:0.9rem;">Your AI receptionist is ready</p>
              </div>
              <div style="background:#fff;border-radius:0 0 12px 12px;padding:32px;border:1px solid #e2e8f0;border-top:none;">
                <p style="color:#1a1535;font-size:1rem;font-weight:600;margin-bottom:8px;">Hi ${clientData.contact_name},</p>
                <p style="color:#475569;font-size:0.9rem;line-height:1.7;margin-bottom:24px;">
                  Welcome to Mash! Your AI receptionist for <strong>${clientData.business_name}</strong> is being set up and will be live within 24 hours.
                </p>
                <div style="background:#f5f3ff;border-radius:10px;padding:20px;margin-bottom:24px;border:1px solid #CECBF6;">
                  <p style="font-size:0.8rem;font-weight:700;color:#534AB7;text-transform:uppercase;letter-spacing:1px;margin-bottom:12px;">Your Login Details</p>
                  <p style="margin:0 0 8px;font-size:0.9rem;color:#1a1535;"><strong>Dashboard:</strong> <a href="https://dashboard.mashai.com.au" style="color:#534AB7;">dashboard.mashai.com.au</a></p>
                  <p style="margin:0 0 8px;font-size:0.9rem;color:#1a1535;"><strong>Email:</strong> ${clientData.contact_email}</p>
                  <p style="margin:0;font-size:0.9rem;color:#1a1535;"><strong>Temporary Password:</strong> ${tempPassword}</p>
                </div>
                <p style="color:#94a3b8;font-size:0.82rem;margin-bottom:24px;">Please log in and change your password as soon as possible.</p>
                <a href="https://dashboard.mashai.com.au/login" style="display:block;text-align:center;background:linear-gradient(135deg,#534AB7,#7F77DD);color:#fff;padding:14px 20px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.9rem;">Log In to Your Dashboard →</a>
                <div style="margin-top:24px;padding-top:24px;border-top:1px solid #f1f5f9;">
                  <p style="color:#94a3b8;font-size:0.8rem;line-height:1.6;">
                    Questions? Reply to this email or contact us at <a href="mailto:info@karnaconnect.com.au" style="color:#534AB7;">info@karnaconnect.com.au</a><br/>
                    Mash · A KarnaConnect product · ABN 84 924 272 443
                  </p>
                </div>
              </div>
            </div>
          `;

          try {
            await resend.emails.send({
            from: 'Mash <noreply@mashai.com.au>',
            to: clientData.contact_email,
            subject: 'Welcome to Mash — Your login details',
            html: welcomeHtml
          });
          console.log('Welcome email sent to:', clientData.contact_email);
          } catch (emailErr) {
            console.log('Welcome email error:', emailErr.message);
          }
        }
      }
    }
  }

  if (event.type === 'customer.subscription.deleted') {
    const subscription = event.data.object;
    await supabase.from('clients').update({ active: false }).eq('stripe_subscription_id', subscription.id);
    console.log('Client deactivated - subscription cancelled');
  }

  if (event.type === 'invoice.payment_failed') {
    const invoice = event.data.object;
    await supabase.from('clients').update({ active: false }).eq('stripe_subscription_id', invoice.subscription);
    console.log('Client deactivated - payment failed');
  }

  if (event.type === 'invoice.payment_succeeded') {
    const invoice = event.data.object;
    await supabase.from('clients').update({ active: true }).eq('stripe_subscription_id', invoice.subscription);
    console.log('Client reactivated - payment succeeded');
  }

  res.json({ received: true });
});

app.post('/send-digests', async (req, res) => {
  const { type } = req.body; // 'daily' or 'weekly'
  if (!type || !['daily', 'weekly'].includes(type)) return res.status(400).json({ error: 'Invalid type' });

  const now = new Date();
  const since = new Date(now);
  if (type === 'daily') since.setDate(since.getDate() - 1);
  else since.setDate(since.getDate() - 7);

  const { data: clients } = await supabase
    .from('clients')
    .select('id, business_name, contact_name, contact_email, digest_frequency')
    .eq('active', true)
    .eq('digest_frequency', type);

  if (!clients || clients.length === 0) return res.json({ sent: 0 });

  let sent = 0;
  for (const client of clients) {
    const { data: calls } = await supabase
      .from('calls')
      .select('*')
      .eq('client_id', client.id)
      .gte('created_at', since.toISOString())
      .order('created_at', { ascending: false });

    if (!calls) continue;

    const total = calls.length;
    const completed = calls.filter(c => c.call_outcome && c.call_outcome.includes('ended')).length;
    const missed = calls.filter(c => c.call_outcome === 'no-answer').length;
    const voicemails = calls.filter(c => c.call_outcome === 'voicemail').length;
    const totalSecs = calls.filter(c => c.call_duration).reduce((s, c) => s + parseFloat(c.call_duration), 0);
    const hoursHandled = (totalSecs / 3600).toFixed(1);
    const periodLabel = type === 'daily' ? 'Yesterday' : 'This Week';
    const topCalls = calls.filter(c => c.call_summary).slice(0, 5);

    const summaryRows = topCalls.map(c => `
      <tr>
        <td style="padding:10px 0;border-bottom:1px solid #f1f5f9;font-size:0.82rem;color:#475569;">${new Date(c.created_at).toLocaleString('en-AU', { timeZone: 'Australia/Perth', day:'numeric', month:'short', hour:'2-digit', minute:'2-digit' })}</td>
        <td style="padding:10px 0;border-bottom:1px solid #f1f5f9;font-size:0.82rem;color:#475569;">${c.caller_number || 'Unknown'}</td>
        <td style="padding:10px 8px;border-bottom:1px solid #f1f5f9;font-size:0.82rem;color:#475569;">${c.call_summary || ''}</td>
      </tr>`).join('');

    const html = `
      <div style="font-family:Segoe UI,sans-serif;max-width:600px;margin:0 auto;background:#f8fafc;padding:20px;">
        <div style="background:linear-gradient(135deg,#1a1535,#211a42);border-radius:12px 12px 0 0;padding:32px;text-align:center;">
          <svg width="48" height="48" viewBox="0 0 48 48" style="margin-bottom:16px;">
            <circle cx="24" cy="24" r="24" fill="#EEEDFE"/>
            <rect x="10" y="18" width="4" height="12" rx="2" fill="#534AB7"/>
            <rect x="16" y="13" width="4" height="22" rx="2" fill="#534AB7"/>
            <rect x="22" y="8" width="4" height="32" rx="2" fill="#7F77DD"/>
            <rect x="28" y="13" width="4" height="22" rx="2" fill="#534AB7"/>
            <rect x="34" y="18" width="4" height="12" rx="2" fill="#534AB7"/>
          </svg>
          <h1 style="color:#fff;margin:0;font-size:1.3rem;font-weight:800;">${periodLabel}'s Summary</h1>
          <p style="color:#AFA9EC;margin:8px 0 0;font-size:0.85rem;">${client.business_name} · Mash AI Receptionist</p>
        </div>
        <div style="background:#fff;border-radius:0 0 12px 12px;padding:32px;border:1px solid #e2e8f0;border-top:none;">
          <p style="color:#1a1535;font-size:0.9rem;font-weight:600;margin-bottom:20px;">Hi ${client.contact_name},</p>
          <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:12px;margin-bottom:28px;">
            ${[['📞','Total Calls',total],['✅','Completed',completed],['❌','Missed',missed],['📬','Voicemails',voicemails]].map(([icon,label,val]) => `
            <div style="background:#f5f3ff;border-radius:10px;padding:14px;text-align:center;">
              <div style="font-size:1.2rem;margin-bottom:4px;">${icon}</div>
              <div style="font-size:1.3rem;font-weight:800;color:#1a1535;">${val}</div>
              <div style="font-size:0.7rem;color:#94a3b8;font-weight:600;">${label}</div>
            </div>`).join('')}
          </div>
          <p style="font-size:0.82rem;color:#94a3b8;margin-bottom:20px;">⏱ Mash handled <strong>${hoursHandled} hours</strong> of calls on your behalf.</p>
          ${topCalls.length > 0 ? `
          <div style="margin-bottom:24px;">
            <p style="font-size:0.78rem;font-weight:700;text-transform:uppercase;letter-spacing:1px;color:#534AB7;margin-bottom:12px;">Recent Calls</p>
            <table style="width:100%;border-collapse:collapse;">
              <tr>
                <th style="text-align:left;font-size:0.7rem;color:#94a3b8;font-weight:700;text-transform:uppercase;letter-spacing:1px;padding-bottom:8px;">Time</th>
                <th style="text-align:left;font-size:0.7rem;color:#94a3b8;font-weight:700;text-transform:uppercase;letter-spacing:1px;padding-bottom:8px;">Caller</th>
                <th style="text-align:left;font-size:0.7rem;color:#94a3b8;font-weight:700;text-transform:uppercase;letter-spacing:1px;padding-bottom:8px;">Summary</th>
              </tr>
              ${summaryRows}
            </table>
          </div>` : ''}
          <a href="https://dashboard.mashai.com.au" style="display:block;text-align:center;background:linear-gradient(135deg,#534AB7,#7F77DD);color:#fff;padding:14px 20px;border-radius:8px;text-decoration:none;font-weight:700;font-size:0.9rem;">View Full Dashboard →</a>
          <div style="margin-top:24px;padding-top:24px;border-top:1px solid #f1f5f9;">
            <p style="color:#94a3b8;font-size:0.75rem;">Mash · A KarnaConnect product · ABN 84 924 272 443<br/>
            <a href="https://dashboard.mashai.com.au" style="color:#534AB7;">dashboard.mashai.com.au</a></p>
          </div>
        </div>
      </div>`;

    try {
      await resend.emails.send({
        from: 'Mash <noreply@mashai.com.au>',
        to: client.contact_email,
        subject: `${periodLabel}'s Mash Summary — ${client.business_name}`,
        html
      });
      sent++;
    } catch (err) {
      console.log('Digest email error for', client.business_name, err.message);
    }
  }

  res.json({ sent });
});

// Daily digest — 8am AWST (UTC+8) = midnight UTC
cron.schedule('0 0 * * *', async () => {
  console.log('Running daily digest...');
  try {
    const res = await fetch(`http://localhost:${process.env.PORT || 3000}/send-digests`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'daily' })
    });
    const data = await res.json();
    console.log('Daily digest sent:', data.sent, 'emails');
  } catch (err) { console.log('Daily digest error:', err.message); }
});

// Weekly digest — Monday 8am AWST = Monday midnight UTC
cron.schedule('0 0 * * 1', async () => {
  console.log('Running weekly digest...');
  try {
    const res = await fetch(`http://localhost:${process.env.PORT || 3000}/send-digests`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'weekly' })
    });
    const data = await res.json();
    console.log('Weekly digest sent:', data.sent, 'emails');
  } catch (err) { console.log('Weekly digest error:', err.message); }
});

// ── Campaign routes ───────────────────────────────────────────────────────────

// Create campaign + contacts
app.post('/campaigns', async (req, res) => {
  try {
    const { clientId, outboundAgentId, name, scheduledAt, dncCheckedAt, settings = {} } = req.body;
    let { contacts } = req.body;
    if (!clientId || !outboundAgentId || !name || !scheduledAt || !contacts?.length) {
      return res.status(400).json({ error: 'Missing required fields' });
    }

    const campaignRow = { client_id: clientId, outbound_agent_id: outboundAgentId, name, scheduled_at: scheduledAt };
    let skipped = { invalid: 0, duplicate: 0, doNotCall: 0 };

    // Sales (cold outreach) campaigns: list must be washed against the Do Not Call
    // Register within the last 30 days, numbers are cleaned and checked against
    // our own do-not-call list, and calls are paced inside calling hours.
    if (await outreach.isSalesAgent(outboundAgentId)) {
      const washed = dncCheckedAt ? new Date(dncCheckedAt) : null;
      if (process.env.DNCR_CHECK === 'on' && (!washed || isNaN(washed) || (Date.now() - washed.getTime()) > 30 * 86400000)) {
        return res.status(400).json({ error: 'Wash this list against the Do Not Call Register (within the last 30 days) and enter the date before creating a sales campaign.' });
      }
      const d = outreach.DEFAULT_SALES_CAMPAIGN;
      Object.assign(campaignRow, {
        dnc_checked_at: washed && !isNaN(washed) ? dncCheckedAt : null,
        timezone: settings.timezone || d.timezone,
        window_start: settings.windowStart || d.window_start,
        window_end: settings.windowEnd || d.window_end,
        weekdays_only: settings.weekdaysOnly !== undefined ? !!settings.weekdaysOnly : d.weekdays_only,
        max_concurrent: Math.min(Math.max(parseInt(settings.maxConcurrent) || d.max_concurrent, 1), 5)
      });
      const seen = new Set(), clean = [];
      for (const c of contacts) {
        const phone = outreach.normalizeAuPhone(c.phone_number);
        if (!phone) { skipped.invalid++; continue; }
        if (seen.has(phone)) { skipped.duplicate++; continue; }
        seen.add(phone);
        if (await outreach.isOnDoNotCall(phone)) { skipped.doNotCall++; continue; }
        clean.push({ ...c, phone_number: phone });
      }
      contacts = clean;
      if (!contacts.length) return res.status(400).json({ error: 'No callable numbers left after cleaning the list', skipped });
    }

    campaignRow.total_contacts = contacts.length;
    const { data: campaign, error: ce } = await supabase
      .from('campaigns')
      .insert(campaignRow)
      .select().single();
    if (ce) throw ce;

    const rows = contacts.map(c => ({
      campaign_id: campaign.id,
      name: c.name || null,
      phone_number: c.phone_number,
      business_name: c.business_name || null,
      industry: c.industry || null,
      suburb: c.suburb || null
    }));
    const { error: cce } = await supabase.from('campaign_contacts').insert(rows);
    if (cce) throw cce;

    res.json({ success: true, campaignId: campaign.id, contacts: rows.length, skipped });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List campaigns for a client
app.get('/campaigns/:clientId', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('campaigns')
      .select('*, outbound_agents(label)')
      .eq('client_id', req.params.clientId)
      .order('scheduled_at', { ascending: false });
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Get contacts for a campaign
app.get('/campaigns/:campaignId/contacts', async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('campaign_contacts')
      .select('*')
      .eq('campaign_id', req.params.campaignId)
      .order('created_at');
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Cancel a campaign
app.post('/campaigns/:campaignId/cancel', async (req, res) => {
  try {
    const { error } = await supabase
      .from('campaigns')
      .update({ status: 'cancelled' })
      .eq('id', req.params.campaignId)
      .in('status', ['scheduled', 'running', 'waiting']);
    if (error) throw error;
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Campaign runner (cron every minute) ──────────────────────────────────────
async function runCampaign(campaign) {
  console.log(`Running campaign: ${campaign.name} (${campaign.id})`);

  // Mark as running
  await supabase.from('campaigns').update({ status: 'running' }).eq('id', campaign.id);

  // Get agent details
  const { data: agent } = await supabase
    .from('outbound_agents')
    .select('vapi_agent_id, vapi_phone_number_id')
    .eq('id', campaign.outbound_agent_id)
    .single();

  if (!agent) {
    await supabase.from('campaigns').update({ status: 'failed' }).eq('id', campaign.id);
    return;
  }

  // Get pending contacts
  const { data: contacts } = await supabase
    .from('campaign_contacts')
    .select('*')
    .eq('campaign_id', campaign.id)
    .eq('status', 'pending');

  let called = 0, failed = 0;

  for (const contact of contacts || []) {
    try {
      await supabase.from('campaign_contacts').update({ status: 'calling' }).eq('id', contact.id);

      const vapiRes = await fetch('https://api.vapi.ai/call/phone', {
        method: 'POST',
        headers: { 'Authorization': `Bearer ${process.env.VAPI_API_KEY}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          assistantId: agent.vapi_agent_id,
          phoneNumberId: agent.vapi_phone_number_id,
          customer: { number: contact.phone_number, name: contact.name || undefined }
        })
      });

      const result = await vapiRes.json();
      if (vapiRes.ok) {
        await supabase.from('campaign_contacts').update({ status: 'called', call_id: result.id }).eq('id', contact.id);
        called++;
      } else {
        await supabase.from('campaign_contacts').update({ status: 'failed' }).eq('id', contact.id);
        failed++;
      }
    } catch (err) {
      await supabase.from('campaign_contacts').update({ status: 'failed' }).eq('id', contact.id);
      failed++;
    }

    // 3 second delay between calls to avoid rate limiting
    await new Promise(r => setTimeout(r, 3000));
  }

  await supabase.from('campaigns').update({
    status: 'completed',
    called_count: called,
    failed_count: failed
  }).eq('id', campaign.id);

  console.log(`Campaign complete: ${campaign.name} — ${called} called, ${failed} failed`);
}

// ── Missed end-of-call reports ────────────────────────────────────────────────
// VAPI's end-of-call webhook doesn't always arrive (two Single Calls on 20 Nov never did). Every 5 minutes,
// ask VAPI for the sales agent's calls from the last 6 hours and save any the webhook missed.
async function saveMissedSalesCalls() {
  if (!process.env.VAPI_API_KEY) return;
  const { data: agents } = await supabase.from('outbound_agents').select('vapi_agent_id').eq('purpose', 'sales');
  for (const { vapi_agent_id: assistantId } of agents || []) {
    if (!assistantId) continue;
    const since = new Date(Date.now() - 6 * 3600000).toISOString();
    const r = await fetch(`https://api.vapi.ai/call?assistantId=${assistantId}&createdAtGt=${encodeURIComponent(since)}&limit=100`, {
      headers: { 'Authorization': 'Bearer ' + process.env.VAPI_API_KEY }
    });
    if (!r.ok) { console.error('Missed-call check: VAPI list failed', r.status); continue; }
    const vapiCalls = await r.json();
    // Only calls that ended more than 3 minutes ago, so the normal webhook has had its chance
    const ended = (Array.isArray(vapiCalls) ? vapiCalls : []).filter(c => c.status === 'ended' && c.endedAt && Date.now() - new Date(c.endedAt).getTime() > 3 * 60000);
    if (!ended.length) continue;
    const { data: saved } = await supabase.from('calls').select('vapi_call_id').in('vapi_call_id', ended.map(c => c.id));
    const have = new Set((saved || []).map(c => c.vapi_call_id));
    for (const c of ended.filter(c => !have.has(c.id))) {
      console.log('Missed-call check: saving call the webhook missed', c.id);
      const startedAt = c.startedAt || c.createdAt;
      await handleEndOfCallReport({
        type: 'end-of-call-report',
        call: c,
        customer: c.customer,
        analysis: c.analysis || {},
        artifact: c.artifact || { transcript: c.transcript, recordingUrl: c.recordingUrl },
        endedReason: c.endedReason,
        endedAt: c.endedAt,
        durationSeconds: startedAt ? (new Date(c.endedAt) - new Date(startedAt)) / 1000 : null
      }).catch(err => console.error('Missed-call check: save failed', c.id, err.message));
    }
  }
}
cron.schedule('*/5 * * * *', () => saveMissedSalesCalls().catch(err => console.error('Missed-call check error:', err.message)));
setTimeout(() => saveMissedSalesCalls().catch(() => {}), 60000);

cron.schedule('* * * * *', async () => {
  try {
    const { data: due } = await supabase
      .from('campaigns')
      .select('*, outbound_agents(purpose)')
      .eq('status', 'scheduled')
      .lte('scheduled_at', new Date().toISOString());

    // Sales campaigns are paced separately (calling hours, one call at a time)
    for (const campaign of (due || []).filter(c => c.outbound_agents?.purpose !== 'sales')) {
      runCampaign(campaign).catch(err => console.error('Campaign error:', err.message));
    }
  } catch (err) {
    console.error('Campaign cron error:', err.message);
  }
  await outreach.tickSalesCampaigns();
});

// ── Recordings ───────────────────────────────────────────────────────────────
// VAPI keeps recordings in a private bucket and only serves them for 14 days on
// our plan, so each recording is copied into a private Supabase Storage bucket
// when the call ends. Playback is served from there, falling back to VAPI.
const RECORDINGS_BUCKET = 'call-recordings';
let recordingsBucketReady = null;

function ensureRecordingsBucket() {
  if (!recordingsBucketReady) {
    recordingsBucketReady = supabase.storage.createBucket(RECORDINGS_BUCKET, { public: false })
      .then(({ error }) => {
        if (error && !/already exists/i.test(error.message)) {
          recordingsBucketReady = null;
          throw error;
        }
      });
  }
  return recordingsBucketReady;
}

const recordingPath = (vapiCallId) => `${vapiCallId}.wav`;

// Ask VAPI for a recording. Returns { signedUrl } or { response } on success,
// otherwise { attempts } with each endpoint's status and error body.
async function getVapiRecording(vapiCallId) {
  const attempts = [];
  // Try the combined mono file first, then stereo for calls that only have that
  for (const kind of ['mono-recording', 'stereo-recording']) {
    const vapiRes = await fetch(`https://api.vapi.ai/call/${encodeURIComponent(vapiCallId)}/${kind}`, {
      headers: { 'Authorization': `Bearer ${process.env.VAPI_API_KEY}` },
      redirect: 'manual'
    });

    const signedUrl = vapiRes.headers.get('location');
    if (vapiRes.status >= 300 && vapiRes.status < 400 && signedUrl) return { signedUrl };
    if (vapiRes.ok) return { response: vapiRes };

    const body = (await vapiRes.text().catch(() => '')).slice(0, 300);
    attempts.push({ endpoint: kind, status: vapiRes.status, body });
  }
  return { attempts };
}

async function archiveRecording(vapiCallId) {
  const result = await getVapiRecording(vapiCallId);
  if (result.attempts) throw new Error(`VAPI refused recording: ${JSON.stringify(result.attempts)}`);

  const audioRes = result.response || await fetch(result.signedUrl);
  if (!audioRes.ok) throw new Error(`Recording download failed: ${audioRes.status}`);
  const audio = Buffer.from(await audioRes.arrayBuffer());

  await ensureRecordingsBucket();
  const { error } = await supabase.storage.from(RECORDINGS_BUCKET).upload(recordingPath(vapiCallId), audio, {
    contentType: audioRes.headers.get('content-type') || 'audio/wav',
    upsert: true
  });
  if (error) throw error;
  console.log('Recording archived:', vapiCallId, audio.length, 'bytes');
}

app.get('/recording/:vapiCallId', async (req, res) => {
  const { vapiCallId } = req.params;
  try {
    // 1. Our own copy
    const { data: stored } = await supabase.storage.from(RECORDINGS_BUCKET)
      .createSignedUrl(recordingPath(vapiCallId), 3600);
    if (stored?.signedUrl) {
      res.setHeader('Cache-Control', 'no-store');
      return res.redirect(302, stored.signedUrl);
    }

    // 2. VAPI (only works within the plan's retention window)
    const result = await getVapiRecording(vapiCallId);
    if (result.attempts) {
      console.error('Recording fetch failed:', vapiCallId, JSON.stringify(result.attempts));
      const notFound = result.attempts.every(a => a.status === 404);
      return res.status(notFound ? 404 : 502).json({ error: 'Recording not available', vapi: result.attempts });
    }

    // Recording is still on VAPI but not archived yet (e.g. call predates archiving) — copy it now
    archiveRecording(vapiCallId).catch(err => console.error('Recording archive failed:', vapiCallId, err.message));

    if (result.signedUrl) {
      res.setHeader('Cache-Control', 'no-store');
      return res.redirect(302, result.signedUrl);
    }

    // VAPI returned the audio itself rather than a redirect — stream it through
    const vapiRes = result.response;
    res.setHeader('Content-Type', vapiRes.headers.get('content-type') || 'audio/wav');
    const contentLength = vapiRes.headers.get('content-length');
    if (contentLength) res.setHeader('Content-Length', contentLength);
    res.setHeader('Cache-Control', 'private, max-age=300');
    Readable.fromWeb(vapiRes.body).pipe(res);
  } catch (err) {
    console.error('Recording proxy error:', err.message);
    if (!res.headersSent) res.status(500).json({ error: err.message });
  }
});

// ── Outbound agents list ──────────────────────────────────────────────────────
app.get('/outbound-agents/:clientId', async (req, res) => {
  try {
    const { clientId } = req.params;
    const { data, error } = await supabase
      .from('outbound_agents')
      .select('id, label, vapi_agent_id, vapi_phone_number_id, purpose')
      .eq('client_id', clientId)
      .order('created_at');
    if (error) throw error;
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// ── Outbound call ─────────────────────────────────────────────────────────────
app.post('/call/outbound', async (req, res) => {
  try {
    const { agentId, phoneNumberId, customerNumber, customerName, businessName, industry, suburb } = req.body;
    if (!agentId || !phoneNumberId || !customerNumber) {
      return res.status(400).json({ error: 'agentId, phoneNumberId and customerNumber are required' });
    }
    if (await outreach.isOnDoNotCall(customerNumber)) {
      return res.status(400).json({ error: 'This number is on the Mash do-not-call list' });
    }
    // Sales agent: give it the right business, industry playbook and suburb (from the lead or the form)
    let sales = null;
    if (await outreach.isSalesAgentVapiId(agentId)) {
      sales = await outreach.singleCallSetup({ customerNumber, customerName, businessName, industry, suburb });
      if (sales.error) return res.status(400).json({ error: sales.error });
    }
    const vapiRes = await fetch('https://api.vapi.ai/call/phone', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${process.env.VAPI_API_KEY}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        assistantId: agentId,
        phoneNumberId,
        customer: { number: customerNumber, name: customerName || undefined },
        ...(sales ? {
          assistantOverrides: { variableValues: sales.variables },
          // Known lead: the outcome updates that lead (Hot, Wants more info, follow-ups) like a campaign call
          ...(sales.lead && sales.lead.source !== 'Test' ? { metadata: { leadId: sales.lead.id } } : {})
        } : {})
      })
    });
    const result = await vapiRes.json();
    if (!vapiRes.ok) return res.status(vapiRes.status).json({ error: result });
    if (sales?.lead && sales.lead.source !== 'Test') await outreach.singleCallStarted(sales.lead, result.id).catch(err => console.error('Lead update after Single Call failed:', err.message));
    res.json({ success: true, callId: result.id });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Server running on port ${PORT}`));
